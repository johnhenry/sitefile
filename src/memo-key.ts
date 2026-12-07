// Memo keys (see `./memo.ts`), with no `node:` import: the stage runner (`./stages.ts`) makes them in every host.
import { sha256 } from './digest.js';

/** A memo key: the digest of its parts (strings joined unambiguously). */
export function memoKey(...parts: readonly string[]): string {
  return sha256(parts.map((p) => `${p.length}:${p}`).join(''));
}

/**
 * An unambiguous text form of a JSON-like value (imported data, ARG/LET values, plans).
 * Unlike JSON.stringify alone it tells `undefined`, NaN and ±Infinity apart from null.
 */
export function valueKey(v: unknown): string {
  return (
    JSON.stringify(v, (_k, x: unknown) => {
      if (x === undefined) return { '\u0000': 'undefined' };
      if (typeof x === 'number' && !Number.isFinite(x)) return { '\u0000': String(x) };
      if (x instanceof Map) return { '\u0000': 'map', entries: [...x] };
      return x;
    }) ?? 'undefined'
  );
}
