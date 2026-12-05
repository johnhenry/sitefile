// Network conformance cases: case directories whose case.json has "network": true.
//
// case.json fields for a network case:
//   steps    list of CLI invocations, each an argv array or { args, env, stdin, cwd }
//            (`stdin` is the text fed to the command's standard input; `cwd` is the
//            directory the command runs in, for what a command finds in the current
//            directory: default the repository root). Every implementation runs them in
//            order and stops at the first failure, unless `continue` is set.
//            Step exit codes and `error[CODE]: …` lines must match.
//   continue true: a failed step does not end the case, so one case can hold several refusals
//            (`outputs` are still compared only when every step succeeded)
//   chmod    { "path in the context": "000", … }: modes given to files of each implementation's
//            context copy before the steps (Git keeps no such mode), for files that exist and
//            cannot be read. Such a case is skipped where modes do not keep a file from being
//            read (Windows, or running as root).
//   expect   [[step index, text], …]: that step's stdout must be exactly this text in both
//            implementations (needs "stdout": true)
//   expectError  [[step index, text], …]: that step's `error…` line (scrubbed) must be exactly this text in
//            both implementations: for messages that name a command or a kind of file, which two
//            implementations could get wrong in the same way
//   scrub    [[regex, replacement], …] applied to every step's stdout and error line
//            before they are compared (what legitimately differs: a Last-Modified time)
//   outputs  [[path, kind], …] under ${OUT} compared after the steps succeed
//            (kind: tree | archive | bytes | oci); default none. A path written
//            ctx:<path> is in the context copy instead (e.g. a vendor directory).
//   stdout   true: every step's stdout must be identical too (paths to the
//            implementation's scratch directory are replaced by ${TMP}).
//   stderr   true: every step's `warning:` and `note:` lines on standard error must be identical too
//            (scrubbed as stdout is).
//   lock     true: Sitefile.lock in the context copy must be byte-identical
//            (or absent in both) after the steps.
//   manifests  ["repo:tag", …] (placeholders allowed, e.g. conf/cache-${IMPL}:1):
//            the digests of these manifests in the mock registry after the
//            steps must be equal between implementations (bytes pushed)
//   errors   "code": compare only the error code, for errors whose text embeds
//            a third-party library's wording; default the whole line.
//
// Placeholders, substituted in args, env values and the context's text files:
//   ${HTTPS}     https://127.0.0.1:<port> of the local HTTPS server (servers.mjs)
//   ${PROXIED}   the same server as https://proxied.test:<port>: a name only the proxy resolves
//   ${PROXY}     http://127.0.0.1:<port> of the local HTTP proxy (CONNECT to refused.test is refused)
//   ${REGISTRY}  127.0.0.1:<port> of the mock registry
//   ${CTX}       this implementation's copy of the case directory
//   ${OUT}       this implementation's output directory
//   ${TMP}       this implementation's scratch directory
//   ${IMPL}      ts or rust
//   ${GIT_V1}, ${GIT_V2}  commits of the mock Git repository ${HTTPS}/repo.git
//                (v1 is tagged v1; main moved to v2)
//   ${STAGES_V1}, ${STAGES_V2}  the same for ${HTTPS}/stages.git (a Sitefile of shared stages)
// Only ${HTTPS}, ${PROXIED}, ${PROXY}, ${REGISTRY}, ${GIT_V1}/${GIT_V2} and ${STAGES_V1}/${STAGES_V2} are replaced
// inside context files (templates use ${…} for their own variables).
//
// Each implementation gets its own context copy, SITEFILE_HOME, HOME and
// DOCKER_CONFIG under its scratch directory, so lockfiles, image stores and
// credentials never interfere with each other or with the user's. Detached servers
// the steps started (`serve -d`, `up`) are stopped and removed when the case ends.

import { promises as fs } from 'node:fs';
import path from 'node:path';

const FILE_VARS = ['HTTPS', 'PROXIED', 'PROXY', 'REGISTRY', 'GIT_V1', 'GIT_V2', 'STAGES_V1', 'STAGES_V2'];

function substitute(s, vars, names = Object.keys(vars)) {
  let out = s;
  for (const k of names) out = out.split('${' + k + '}').join(vars[k]);
  return out;
}

async function copyContext(from, to, vars) {
  await fs.mkdir(to, { recursive: true });
  for (const e of await fs.readdir(from, { withFileTypes: true })) {
    if (e.name === 'case.json') continue;
    const src = path.join(from, e.name);
    const dst = path.join(to, e.name);
    if (e.isDirectory()) await copyContext(src, dst, vars);
    else {
      const bytes = await fs.readFile(src);
      const text = bytes.toString('utf8');
      const isText = Buffer.from(text, 'utf8').equals(bytes);
      await fs.writeFile(dst, isText ? substitute(text, vars, FILE_VARS) : bytes);
      await fs.chmod(dst, (await fs.stat(src)).mode & 0o777);
    }
  }
}

const readOrNull = (p) => fs.readFile(p, 'utf8').catch((e) => (e.code === 'ENOENT' ? null : Promise.reject(e)));

/** Stop and remove every detached server recorded in `env.SITEFILE_HOME` (nothing is run when it has no record). */
async function stopServers(ctx, cmd, env) {
  const records = await fs.readdir(path.join(env.SITEFILE_HOME, 'servers')).catch(() => []);
  if (!records.some((n) => n.endsWith('.json'))) return;
  let ids = [];
  try {
    // A record of another runtime (a case's fixture) is not a server of ours to stop.
    ids = JSON.parse((await ctx.run(cmd, ['servers', '-a', '--json'], env)).stdout).filter((s) => s.status !== 'unmanaged').map((s) => s.id);
  } catch {
    /* no list: nothing this can stop (the run's final check reports a worker that is left) */
  }
  if (ids.length > 0) await ctx.run(cmd, ['server', 'rm', '-f', ...ids], env);
}

/**
 * Run one network case with both implementations.
 * ctx: { impls: [[name, cmd]], tmp, cwd (the CLIs' working directory), servers, run, outputOf, errorLine }
 */
export async function runNetworkCase(c, ctx) {
  const r = {};
  if (c.chmod && (process.platform === 'win32' || process.getuid?.() === 0)) {
    const none = { code: 0, error: '', ms: 0, steps: [] };
    return { name: c.name, compare: 'network', pass: true, ts: none, rust: none, detail: ['skipped: file modes do not keep a file from being read here'] };
  }
  const codeOf = (line) => /^error\[([A-Z_]+)\]/.exec(line)?.[1] ?? line;
  for (const [impl, cmd] of ctx.impls) {
    const base = path.join(ctx.tmp, impl, c.name.replace(/[/:]/g, '_'));
    const vars = { ...ctx.servers.vars, CTX: path.join(base, 'ctx'), OUT: path.join(base, 'out'), TMP: base, IMPL: impl };
    await fs.mkdir(vars.OUT, { recursive: true });
    await copyContext(c.context, vars.CTX, vars);
    for (const [rel, mode] of Object.entries(c.chmod ?? {})) await fs.chmod(path.join(vars.CTX, rel), parseInt(mode, 8));
    const env = {
      ...ctx.servers.env,
      SITEFILE_HOME: path.join(base, 'home'),
      HOME: path.join(base, 'user'),
      DOCKER_CONFIG: path.join(base, 'docker'),
      SITEFILE_REGISTRY_AUTH: undefined,
      SITEFILE_INSECURE_REGISTRIES: undefined,
    };
    const steps = [];
    let ms = 0;
    let spawnError;
    for (const step of c.steps ?? []) {
      const { args, env: stepEnv = {}, stdin, cwd } = Array.isArray(step) ? { args: step } : step;
      const argv = args.map((a) => substitute(a, vars));
      const e = { ...env, ...Object.fromEntries(Object.entries(stepEnv).map(([k, v]) => [k, substitute(v, vars)])) };
      const res = await ctx.run(cmd, argv, e, cwd === undefined ? undefined : substitute(cwd, vars), stdin === undefined ? undefined : substitute(stdin, vars));
      ms += res.ms;
      spawnError ??= res.spawnError;
      // Paths to this implementation's scratch directory (absolute, or relative to
      // the CLIs' working directory) differ between the two runs; so does whatever `scrub` names.
      // `serve --respond-stdin` lists each answer's headers in the order its implementation made them (Headers
      // sorts them, Rust keeps the order it wrote); the answers are compared with their headers sorted.
      if (argv.includes('--respond-stdin')) {
        try {
          res.stdout = JSON.stringify(JSON.parse(res.stdout).map((a) => ({ ...a, headers: [...a.headers].sort((x, y) => (x.join(':') < y.join(':') ? -1 : 1)) }))) + '\n';
        } catch {
          /* not JSON (an error): compared as it is */
        }
      }
      const scrub = (s) => (c.scrub ?? []).reduce((t, [re, to]) => t.replace(new RegExp(re, 'g'), to), s.split(path.relative(ctx.cwd, vars.TMP)).join('${TMP}').split(vars.TMP).join('${TMP}'));
      const line = scrub(ctx.errorLine(res.stderr));
      const said = c.stderr ? scrub(res.stderr.split('\n').filter((l) => l.startsWith('warning') || l.startsWith('note')).join('\n')) : undefined;
      steps.push({ command: argv[0], code: res.code, error: c.errors === 'code' ? codeOf(line) : line, ...(c.stdout ? { stdout: scrub(res.stdout) } : {}), ...(c.stderr ? { stderr: said } : {}) });
      if (res.code !== 0 && !c.continue) break;
    }
    // A step may start detached servers (`serve -d`, `up`), and a case may end on a refusal with some still
    // running: stop and remove every server of this implementation's store, whatever the steps did.
    await stopServers(ctx, cmd, env);
    const last = steps[steps.length - 1] ?? { code: 0, error: '' };
    const out = { code: last.code, error: last.error, ms, spawnError, steps };
    if (steps.every((s) => s.code === 0)) {
      const parts = [];
      for (const [p, kind] of c.outputs ?? []) {
        const where = p.startsWith('ctx:') ? path.join(vars.CTX, p.slice(4)) : path.join(vars.OUT, p);
        const o = await ctx.outputOf(kind, where).catch((err) => ({ digest: `unreadable: ${err.message}` }));
        parts.push(`${p}=${o.digest}`);
      }
      out.output = { digest: parts.join(' | '), files: parts.length };
    }
    if (c.lock) out.lock = await readOrNull(path.join(vars.CTX, 'Sitefile.lock'));
    if (c.manifests) out.manifests = c.manifests.map((k) => `${k.split('${IMPL}').join('*')}=${ctx.servers.manifestDigest(substitute(k, vars))}`).join(' | ');
    r[impl] = out;
  }
  const [a, b] = [r.ts, r.rust];
  const stepsSame = JSON.stringify(a.steps.map((s) => [s.code, s.error, s.stdout, s.stderr])) === JSON.stringify(b.steps.map((s) => [s.code, s.error, s.stdout, s.stderr]));
  // `expect`: [[step index, exact stdout], …] each implementation's step must print.
  const unexpected = (c.expect ?? []).flatMap(([i, text]) => ['ts', 'rust'].filter((impl) => r[impl].steps[i]?.stdout !== text).map((impl) => `${impl} step ${i} printed ${JSON.stringify(r[impl].steps[i]?.stdout)}, expected ${JSON.stringify(text)}`));
  unexpected.push(...(c.expectError ?? []).flatMap(([i, text]) => ['ts', 'rust'].filter((impl) => r[impl].steps[i]?.error !== text).map((impl) => `${impl} step ${i} failed with ${JSON.stringify(r[impl].steps[i]?.error)}, expected ${JSON.stringify(text)}`)));
  const pass = unexpected.length === 0 && !b.spawnError && stepsSame && a.output?.digest === b.output?.digest && (!c.lock || a.lock === b.lock) && a.manifests === b.manifests && !(a.manifests ?? "").includes("=null");
  const detail = [];
  if (!pass) {
    for (const impl of ['ts', 'rust']) {
      for (const s of r[impl].steps) detail.push(`${impl.padEnd(4)} ${s.command}: exit ${s.code} ${s.error}${s.stdout !== undefined ? `\n${s.stdout}` : ''}`);
      if (r[impl].output) detail.push(`${impl.padEnd(4)} outputs ${r[impl].output.digest}`);
      if (r[impl].manifests) detail.push(`${impl.padEnd(4)} manifests ${r[impl].manifests}`);
    }
    detail.push(...unexpected);
    if (c.lock && a.lock !== b.lock) detail.push(`Sitefile.lock differs:\n--- ts\n${a.lock ?? '(none)'}\n--- rust\n${b.lock ?? '(none)'}`);
  }
  return { name: c.name, compare: 'network', pass, ts: a, rust: b, detail };
}
