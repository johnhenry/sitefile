import { test } from 'node:test';
import assert from 'node:assert/strict';
import { awaitReady, type ServerState } from '../src/servers.js';

const record = (extra: Record<string, unknown>): ServerState => ({ id: 'abc', name: 'web', ready: false, ...extra }) as unknown as ServerState;
const waiting = record({});
const failed = record({ error: 'error[E_SERVER]: port 7 on 127.0.0.1 is already in use' });

test('serve -d: a worker that fails fast is reported by its own error, not "exited before it was ready" (#331)', async () => {
  // The worker writes its error to the record and exits while the starter is reading the record: that read
  // returns the record from before the error, and the exit is seen only after it. Modeled exactly: the exit
  // flag turns true during the first read, which answers with the stale record; the next read has the error.
  let exited = false;
  let killed = false;
  let reads = 0;
  await assert.rejects(
    awaitReady(
      async () => {
        reads++;
        if (reads === 1) {
          exited = true;
          return waiting;
        }
        return failed;
      },
      () => exited,
      () => (killed = true),
      { pollMs: 1 },
    ),
    (e: Error & { code?: string }) => {
      assert.equal(e.code, 'E_SERVER');
      assert.equal(e.message, 'port 7 on 127.0.0.1 is already in use');
      return true;
    },
  );
  assert.equal(killed, false, 'a worker that has exited is not killed');
  assert.equal(reads, 2);
});

test('waiting for a worker ends when it is ready, gone, failed or too slow', async () => {
  let reads = 0;
  const up = await awaitReady(async () => (++reads < 3 ? waiting : record({ ready: true, port: 4242 })), () => false, () => assert.fail('not killed'), { pollMs: 1 });
  assert.equal(up.ready, true);
  assert.equal(reads, 3);
  // gone without a word: the generic message
  await assert.rejects(awaitReady(async () => waiting, () => true, () => assert.fail('not killed'), { pollMs: 1 }), { message: 'the server process exited before it was ready' });
  // an error in the record ends the wait and the worker that is still running is killed
  let killed = 0;
  await assert.rejects(awaitReady(async () => failed, () => false, () => killed++, { pollMs: 1 }), { message: 'port 7 on 127.0.0.1 is already in use' });
  assert.equal(killed, 1);
  // too slow: killed once
  killed = 0;
  await assert.rejects(awaitReady(async () => waiting, () => false, () => killed++, { timeoutMs: 30, pollMs: 5 }), { message: 'timed out waiting for the server to start' });
  assert.equal(killed, 1);
});
