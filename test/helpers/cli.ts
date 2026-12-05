import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after } from 'node:test';

// lib/test/helpers/cli.js -> repo root
export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
export const cliPath = path.join(repoRoot, 'lib', 'src', 'cli.js');

const temps: string[] = [];
/** Every SITEFILE_HOME a CLI was run with in this test file. */
const homes = new Set<string>();

// Hooks run in the order they are registered, and this module is evaluated before the body of the test file that
// imports it: this hook runs before any `after` of the file. So it is the one that stops the detached servers a
// test left running (johnhenry/sitefile#369): by the time a later hook ran, the store it would ask was deleted, and
// the workers lived on. Servers first, then the directories.
after(async () => {
  await stopLeftServers();
  for (const d of temps) await fs.rm(d, { recursive: true, force: true });
});

/** Whether `home` has the record of a detached server (`servers/<id>.json`), running or not. */
async function hasServerRecords(home: string): Promise<boolean> {
  const names = await fs.readdir(path.join(home, 'servers')).catch(() => [] as string[]);
  return names.some((n) => n.endsWith('.json'));
}

/**
 * Stop and remove every detached server recorded in a store this test file used: each home a CLI was run with,
 * the process's own `SITEFILE_HOME`, and every temporary directory of {@link tmpDir} (or a directory in it, to two
 * levels: `<tmp>/home`) that holds server records. Returns what it removed, as `name (id) in <home>`.
 */
export async function stopLeftServers(): Promise<string[]> {
  const candidates = new Set<string>(homes);
  if (process.env.SITEFILE_HOME) candidates.add(process.env.SITEFILE_HOME);
  for (const d of temps) {
    candidates.add(d);
    for (const e of await fs.readdir(d, { withFileTypes: true }).catch(() => [])) {
      if (!e.isDirectory()) continue;
      candidates.add(path.join(d, e.name));
      for (const f of await fs.readdir(path.join(d, e.name), { withFileTypes: true }).catch(() => [])) if (f.isDirectory()) candidates.add(path.join(d, e.name, f.name));
    }
  }
  const stopped: string[] = [];
  for (const home of candidates) {
    if (!(await hasServerRecords(home))) continue;
    const listed = await spawnCli(home, ['servers', '-a', '--json']);
    let servers: Array<{ id: string; name: string }> = [];
    try {
      // A record of another runtime (a test wrote it) is not a server of ours to stop.
      servers = (JSON.parse(listed.stdout) as Array<{ id: string; name: string; status: string }>).filter((s) => s.status !== 'unmanaged');
    } catch {
      /* no list: nothing this can stop */
    }
    if (servers.length === 0) continue;
    await spawnCli(home, ['server', 'rm', '-f', ...servers.map((s) => s.id)]);
    stopped.push(...servers.map((s) => `${s.name} (${s.id}) in ${home}`));
  }
  return stopped;
}

/** Note a SITEFILE_HOME that a test runs the CLI with by its own means, so its servers are stopped after the file. */
export function registerHome(home: string): string {
  homes.add(home);
  return home;
}

export async function tmpDir(prefix = 'sitefile-t-'): Promise<string> {
  const d = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), prefix)));
  temps.push(d);
  return d;
}

export interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * Run the CLI with an isolated SITEFILE_HOME (tests must never touch ~/.sitefile). The home is noted: a detached
 * server the command starts there is stopped when the test file ends ({@link stopLeftServers}).
 */
export function runCli(home: string, args: string[], cwd = repoRoot, env: Record<string, string> = {}): Promise<CliResult> {
  homes.add(env.SITEFILE_HOME ?? home);
  return spawnCli(home, args, cwd, env);
}

function spawnCli(home: string, args: string[], cwd = repoRoot, env: Record<string, string> = {}): Promise<CliResult> {
  return new Promise((resolve) => {
    execFile(process.execPath, [cliPath, ...args], { cwd, env: { ...process.env, SITEFILE_HOME: home, ...env } }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr });
    });
  });
}

/** A small site context: index, a nested page, a stylesheet. */
export async function makeSite(extra: Record<string, string> = {}, sitefile?: string): Promise<string> {
  const dir = await tmpDir('sitefile-site-');
  const files: Record<string, string> = {
    'public/index.html': '<!doctype html><title>Home</title><link rel=stylesheet href=style.css>',
    'public/style.css': 'body{margin:0}',
    'public/about/index.html': '<h1>About</h1>',
    ...extra,
  };
  for (const [p, c] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, p)), { recursive: true });
    await fs.writeFile(path.join(dir, p), c);
  }
  await fs.writeFile(path.join(dir, 'Sitefile'), sitefile ?? 'FROM scratch\nCOPY ./public/ /\nEXPORT /\n');
  return dir;
}
