// A Node built-in module where the host has one, with no `node:` import: modules the build core (`./build-core.ts`)
// loads use this for an optional fast path (hashing, Brotli), so a browser, a service worker or a bundler never meets
// a `node:` specifier. `process.getBuiltinModule` is Node's (and Deno's and Bun's); anywhere else this is undefined.

/** The built-in module `name` (`'node:crypto'`), or undefined where there is none (a browser). */
export function nodeBuiltin<T>(name: string): T | undefined {
  const p = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
  return typeof p?.getBuiltinModule === 'function' ? (p.getBuiltinModule(name) as T | undefined) : undefined;
}
