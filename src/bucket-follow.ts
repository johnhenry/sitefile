import path from 'node:path';
import { Buckets } from './bucket.js';
import { SitefileError } from './errors.js';
import type { ServerState } from './servers.js';
import type { Store } from './store.js';
import { pollSnapshot } from './watch.js';

/** How often a server on a bucket looks for changes. */
export const BUCKET_POLL_MS = 250;

/**
 * Keep a server on `bucket:<name>[/prefix]` current. Every {@link BUCKET_POLL_MS} the bucket directory is
 * compared with what was last read (size, mtime, ctime and inode of every entry; links are never followed): the
 * poll only `lstat`s, so its cost is proportional to the number of entries, never to their size. On a change
 * `reload` runs (it reads only the files whose stamp changed, see `BucketReadCache`), so a request made after a put
 * sees the new files within that interval. A reload that fails (a symbolic link planted in the bucket, the bucket
 * removed, a file gone mid-read) is reported once through `onError` and the last good copy stays; it is tried again
 * on the next change and after a second. Returns a function that stops it.
 * Twin: `follow_bucket` in rust/src/bucket.rs.
 */
export function followBucket(
  store: Store,
  source: Extract<ServerState['source'], { kind: 'bucket' }>,
  o: { readonly reload: () => Promise<void>; readonly onError: (e: unknown) => void; readonly pollMs?: number; readonly retryMs?: number },
): () => void {
  const dir = path.join(Buckets.open(store).root, source.name);
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  let last: string | undefined;
  let lastError = '';
  let failedAt: number | undefined;
  const stamp = async (): Promise<string> => {
    const snap = await pollSnapshot({ dirs: [dir], files: [dir] });
    return [...snap.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([p, s]) => `${p}\0${s}`).join('\n');
  };
  const tick = async (): Promise<void> => {
    try {
      const now = await stamp();
      if (stopped) return;
      // The first look reloads too: the server read the bucket before this stamp was taken, and a change in
      // between must not be missed (`reload` keeps the tree it has when nothing differs).
      // A reload that failed is tried again a second later even if nothing changed since: the failure may have been
      // a file that vanished mid-read (a change made while we looked), which leaves nothing new to see.
      const retry = failedAt !== undefined && Date.now() - failedAt >= (o.retryMs ?? 1000);
      if (now !== last || retry) {
        last = now;
        try {
          await o.reload();
          lastError = '';
          failedAt = undefined;
        } catch (e) {
          failedAt = Date.now();
          const text = e instanceof SitefileError ? `error[${e.code}]: ${e.message}` : String((e as Error)?.message ?? e);
          if (text !== lastError) o.onError(e);
          lastError = text;
        }
      }
    } finally {
      if (!stopped) timer = setTimeout(() => void tick(), o.pollMs ?? BUCKET_POLL_MS);
    }
  };
  void tick();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
