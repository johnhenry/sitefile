/**
 * The guard against detached servers that outlive `npm test` (johnhenry/sitefile#369). Loaded once per run, in the
 * test runner's own process (`node --test-global-setup`, see package.json): before the first test file it notes
 * the `serve-worker` processes of this checkout that already run, and after the last one it requires that there are
 * no new ones. A worker left behind fails the run (exit 1, with its command line) and is stopped.
 *
 * A worker is a process whose command line names `serve-worker` under this checkout: the TypeScript CLI's
 * `lib/src/cli/serve-worker.js <id>` and the Rust binary's `rust/target/…/sitefile __serve-worker <id>`. Processes
 * of another checkout, and those that ran before the tests started, are never touched. The check reads `ps`; on
 * Windows, where there is none, it does nothing.
 */
import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// lib/test/helpers/leak-guard.js -> repo root, as written and with links resolved (macOS: /tmp is /private/tmp)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const roots = [...new Set([root, realpathSync(root)])];

export interface Worker {
  readonly pid: number;
  readonly command: string;
}

/** The serve workers of this checkout that are running now (none where `ps` is not available). */
export function listWorkers(): Promise<Worker[]> {
  if (process.platform === 'win32') return Promise.resolve([]);
  return new Promise((resolve) => {
    execFile('ps', ['-Awwo', 'pid=,command='], { maxBuffer: 64 << 20 }, (err, stdout) => {
      if (err) return resolve([]);
      const out: Worker[] = [];
      for (const line of stdout.split('\n')) {
        const m = /^\s*([0-9]+)\s+(.*)$/.exec(line);
        if (!m) continue;
        const command = m[2]!;
        if (command.includes('serve-worker') && roots.some((r) => command.includes(r + path.sep))) out.push({ pid: Number(m[1]), command });
      }
      resolve(out);
    });
  });
}

let before: Set<number> | undefined;
let checked = false;

export async function globalSetup(): Promise<void> {
  before = new Set((await listWorkers()).map((w) => w.pid));
}

export async function globalTeardown(): Promise<void> {
  if (checked || before === undefined) return;
  checked = true;
  const started = before;
  const left = async (): Promise<Worker[]> => (await listWorkers()).filter((w) => !started.has(w.pid));
  // A server that was just told to stop may take a moment to exit.
  let leaked = await left();
  for (let i = 0; i < 20 && leaked.length > 0; i++) {
    await new Promise((r) => setTimeout(r, 100));
    leaked = await left();
  }
  if (leaked.length === 0) return;
  process.stderr.write(
    `\nerror: the tests left ${leaked.length} detached server worker${leaked.length === 1 ? '' : 's'} running (stopped now). ` +
      'A test that starts a server (serve -d, up) must stop it, or run the CLI through test/helpers/cli.ts, which stops them when the file ends:\n' +
      leaked.map((w) => `  ${w.pid} ${w.command}\n`).join(''),
  );
  for (const w of leaked) {
    try {
      process.kill(w.pid, 'SIGTERM');
    } catch {
      /* gone meanwhile */
    }
  }
  process.exitCode = 1;
}
