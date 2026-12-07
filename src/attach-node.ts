// Runs serve-time attachments (./attach.ts) under their limits on Node: each attachment's module in worker
// threads, a fresh instance per call, the worker terminated when a call runs past its time limit. The checks a
// module gets before a server starts are here too. Rust twin: rust/src/attach.rs (wasmtime).
import { Worker } from 'node:worker_threads';
import { sha256 } from './digest.js';
import { SitefileError } from './errors.js';
import { ATTACH_MAX_CALLS, ATTACH_MAX_MODULE, AttachmentFailure, type AttachmentLimits, type AttachmentRunner } from './attach.js';
import { wasmLimitsReason } from './plugins/wasm.js';

const REQUIRED_EXPORTS: ReadonlyArray<[string, WebAssembly.ImportExportKind]> = [
  ['memory', 'memory'],
  ['sitefile_alloc', 'function'],
  ['sitefile_attach', 'function'],
];

function refuse(name: string, why: string): SitefileError {
  return new SitefileError('E_ATTACHMENT', `attachment '${name}': ${why}`);
}

/**
 * The checks a module gets before the server starts: its size, that it is WebAssembly, that it imports nothing,
 * that it has the ABI's exports, and its digest when one is pinned (`E_INTEGRITY`). Returns its digest.
 */
export function checkAttachmentModule(name: string, bytes: Uint8Array, integrity?: string, maxModuleBytes = ATTACH_MAX_MODULE): string {
  if (bytes.byteLength > maxModuleBytes) throw refuse(name, `the module is ${bytes.byteLength} bytes, more than the ${maxModuleBytes} allowed`);
  const digest = sha256(bytes);
  if (integrity !== undefined && integrity !== digest) {
    throw new SitefileError('E_INTEGRITY', `attachment '${name}': integrity mismatch: expected ${integrity}, got ${digest}`);
  }
  let mod: WebAssembly.Module;
  try {
    mod = new WebAssembly.Module(bytes);
  } catch {
    throw refuse(name, 'not a valid WebAssembly module');
  }
  const imports = WebAssembly.Module.imports(mod);
  if (imports.length > 0) {
    const list = imports.map((i) => `${i.module}.${i.name} (${i.kind})`).join(', ');
    throw refuse(name, `an attachment can't import anything, so it can't reach files, the network or the clock; this module imports ${list}`);
  }
  const exports = new Map(WebAssembly.Module.exports(mod).map((e) => [e.name, e.kind]));
  for (const [ename, kind] of REQUIRED_EXPORTS) {
    if (exports.get(ename) !== kind) {
      const plugin = ename === 'sitefile_attach' && exports.get('sitefile_transform') === 'function' ? ' (it exports sitefile_transform: it is a build plugin, for PLUGIN and TRANSFORM)' : '';
      throw refuse(name, `an attachment must export ${kind} '${ename}'${plugin}`);
    }
  }
  const limits = wasmLimitsReason('an attachment', bytes);
  if (limits !== undefined) throw refuse(name, limits);
  return digest;
}

/** Runs inside the worker; plain JavaScript (eval'd). Messages are the same text as rust/src/attach.rs. */
const WORKER = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
const mod = new WebAssembly.Module(workerData.bytes);
const TRAP = 'the module trapped';
const fail = (kind, message) => Object.assign(new Error(message), { kind });
const run = (request) => {
  let ex;
  const over = () => ex !== undefined && ex.memory.buffer.byteLength > workerData.maxMemory;
  const memory = () => fail('memory', 'used more than ' + workerData.memoryMiB + ' MiB of memory');
  const guarded = (f) => {
    let v;
    try {
      v = f();
    } catch {
      throw over() ? memory() : fail('trap', TRAP);
    }
    if (over()) throw memory();
    return v;
  };
  ex = guarded(() => new WebAssembly.Instance(mod, {}).exports);
  const version = ex.sitefile_attach_api_version;
  if (ex.sitefile_alloc.length !== 1 || ex.sitefile_attach.length !== 2 || (version !== undefined && (typeof version !== 'function' || version.length !== 0))) {
    throw fail('abi', "the module's exports do not have the signatures of the attachment ABI");
  }
  if (version !== undefined && guarded(() => version()) !== 1) throw fail('abi', 'sitefile_attach_api_version() must return 1');
  const at = guarded(() => ex.sitefile_alloc(request.length));
  if (typeof at !== 'number' || !Number.isInteger(at)) throw fail('abi', "the module's exports do not have the signatures of the attachment ABI");
  const ptr = at >>> 0;
  if (ptr + request.length > ex.memory.buffer.byteLength) throw fail('abi', 'sitefile_alloc returned a pointer outside memory');
  new Uint8Array(ex.memory.buffer, ptr, request.length).set(request);
  const ret = guarded(() => ex.sitefile_attach(ptr, request.length));
  if (typeof ret !== 'bigint') throw fail('abi', "the module's exports do not have the signatures of the attachment ABI");
  const packed = BigInt.asUintN(64, ret);
  const outPtr = Number(packed >> 32n);
  const outLen = Number(packed & 0xffffffffn);
  if (outPtr + outLen > ex.memory.buffer.byteLength) throw fail('abi', 'sitefile_attach returned a result outside memory');
  if (outLen > workerData.maxResult) throw fail('result', 'the result is larger than ' + workerData.maxResult + ' bytes');
  return new Uint8Array(ex.memory.buffer, outPtr, outLen).slice();
};
parentPort.on('message', ({ id, request }) => {
  try {
    const out = run(request);
    parentPort.postMessage({ id, out }, [out.buffer]);
  } catch (e) {
    parentPort.postMessage({ id, kind: e && e.kind ? e.kind : 'trap', error: e && e.kind ? e.message : TRAP });
  }
});
parentPort.postMessage({ ready: true });
`;

interface Pending {
  resolve: (out: Uint8Array) => void;
  reject: (e: Error) => void;
}

/** One module to run: its bytes (already checked) and limits. */
export interface AttachmentModule {
  readonly bytes: Uint8Array;
  readonly limits: AttachmentLimits;
}

/** One worker thread: one call at a time. The time limit of a call starts when the worker is up and takes it. */
class Lane {
  private worker: Worker | undefined;
  private ready: Promise<void> | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();

  constructor(private readonly module: AttachmentModule) {}

  /** Start the worker (compiling the module in it) and wait until it listens. */
  start(): Promise<void> {
    if (this.worker && this.ready) return this.ready;
    const { limits } = this.module;
    const w = new Worker(WORKER, {
      eval: true,
      workerData: { bytes: this.module.bytes, memoryMiB: limits.memoryMiB, maxMemory: limits.memoryMiB * 1024 * 1024, maxResult: limits.maxResultBytes },
      // The worker's own JavaScript heap; linear memory is checked around each call.
      resourceLimits: { maxOldGenerationSizeMb: 64 },
      env: {},
      stdout: true,
      stderr: true,
    });
    this.worker = w;
    this.ready = new Promise<void>((resolve, reject) => {
      const gone = (): void => {
        if (this.worker !== w) return;
        this.worker = undefined;
        this.ready = undefined;
        for (const p of this.pending.values()) p.reject(new AttachmentFailure('trap', 'the module trapped'));
        this.pending.clear();
        reject(new AttachmentFailure('trap', 'the module trapped'));
      };
      w.on('message', (m: { ready?: boolean; id?: number; out?: Uint8Array; kind?: AttachmentFailure['kind']; error?: string }) => {
        if (m.ready) {
          // An idle worker does not keep the process alive; one that is starting or has a call does.
          if (this.pending.size === 0) w.unref();
          return resolve();
        }
        const p = m.id === undefined ? undefined : this.pending.get(m.id);
        if (!p || m.id === undefined) return;
        this.pending.delete(m.id);
        if (this.pending.size === 0) w.unref();
        if (m.out !== undefined) p.resolve(m.out);
        else p.reject(new AttachmentFailure(m.kind ?? 'trap', m.error ?? 'the module trapped'));
      });
      w.on('error', gone);
      w.on('exit', gone);
    });
    // A lane that fails to start is reported by the call that needed it.
    this.ready.catch(() => undefined);
    return this.ready;
  }

  async call(request: Uint8Array): Promise<Uint8Array> {
    await this.start();
    const worker = this.worker as Worker;
    const id = this.nextId++;
    const ms = this.module.limits.timeoutMs;
    return new Promise<Uint8Array>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (this.worker === worker) {
          this.worker = undefined;
          this.ready = undefined;
        }
        void worker.terminate();
        reject(new AttachmentFailure('timeout', `timed out after ${ms} ms`));
      }, ms);
      this.pending.set(id, {
        resolve: (o) => {
          clearTimeout(timer);
          resolve(o);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      const copy = request.slice();
      worker.ref();
      worker.postMessage({ id, request: copy }, [copy.buffer]);
    });
  }

  close(): void {
    const w = this.worker;
    this.worker = undefined;
    this.ready = undefined;
    if (w) void w.terminate();
  }
}

/**
 * Up to `lanes` workers of one module; a call waits for a free one, up to `waitMs` (default: the module's time
 * limit), and then fails with kind `busy`.
 */
class Pool {
  private readonly idle: Lane[] = [];
  private readonly all: Lane[] = [];
  private readonly waiting: Array<(lane: Lane) => void> = [];

  constructor(
    private readonly module: AttachmentModule,
    private readonly lanes: number,
    private readonly waitMs: number = module.limits.timeoutMs,
  ) {}

  private lane(wait = false): Lane | Promise<Lane> {
    const free = this.idle.pop();
    if (free) return free;
    if (this.all.length < this.lanes) {
      const lane = new Lane(this.module);
      this.all.push(lane);
      return lane;
    }
    if (!wait) {
      return new Promise((resolve) => this.waiting.push(resolve));
    }
    return new Promise((resolve, reject) => {
      const take = (lane: Lane): void => {
        clearTimeout(timer);
        resolve(lane);
      };
      const timer = setTimeout(() => {
        const i = this.waiting.indexOf(take);
        if (i >= 0) this.waiting.splice(i, 1);
        reject(new AttachmentFailure('busy', `${this.lanes} calls were already running`));
      }, this.waitMs);
      this.waiting.push(take);
    });
  }

  async warm(): Promise<void> {
    const lane = await this.lane();
    try {
      await lane.start();
    } finally {
      this.release(lane);
    }
  }

  private release(lane: Lane): void {
    const next = this.waiting.shift();
    if (next) next(lane);
    else this.idle.push(lane);
  }

  async call(request: Uint8Array): Promise<Uint8Array> {
    const lane = await this.lane(true);
    try {
      return await lane.call(request);
    } finally {
      this.release(lane);
    }
  }

  close(): void {
    for (const lane of this.all) lane.close();
    this.all.length = 0;
    this.idle.length = 0;
  }
}

/**
 * The {@link AttachmentRunner} of the Node servers: a pool of up to `lanes` worker threads per attachment
 * ({@link ATTACH_MAX_CALLS}); a call that finds them all busy waits up to `waitMs` (default: the attachment's time
 * limit) and then fails with kind `busy`. An idle worker does not keep the process alive;
 * {@link NodeAttachmentRunner.close} stops them.
 */
export class NodeAttachmentRunner implements AttachmentRunner {
  private readonly pools: Pool[];

  constructor(modules: readonly AttachmentModule[], lanes = ATTACH_MAX_CALLS, waitMs?: number) {
    this.pools = modules.map((m) => new Pool(m, Math.max(1, lanes), waitMs));
  }

  /** Compile every module in a worker, so the first request does not pay for it. */
  async warm(): Promise<void> {
    await Promise.all(this.pools.map((p) => p.warm()));
  }

  call(index: number, request: Uint8Array): Promise<Uint8Array> {
    const pool = this.pools[index];
    if (!pool) return Promise.reject(new AttachmentFailure('abi', 'no such attachment'));
    return pool.call(request);
  }

  /** Stop every worker. */
  close(): void {
    for (const p of this.pools) p.close();
  }
}
