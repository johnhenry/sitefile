import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { SitefileError } from './errors.js';

/**
 * Variable interpolation for Compose files (issue #359), as Compose does it:
 *
 * | Written | Value |
 * | --- | --- |
 * | `$VAR`, `${VAR}` | the variable; when it is not set, an empty string and a warning naming it |
 * | `${VAR:-default}` | `default` when the variable is not set or empty |
 * | `${VAR-default}` | `default` when the variable is not set |
 * | `${VAR:?message}` | an error with `message` when the variable is not set or empty |
 * | `${VAR?message}` | an error with `message` when the variable is not set |
 * | `${VAR:+other}` | `other` when the variable is set and not empty, else an empty string |
 * | `${VAR+other}` | `other` when the variable is set, else an empty string |
 * | `$$` | a literal `$` |
 *
 * A name is `[A-Za-z_][A-Za-z0-9_]*`. `default` and `other` may hold variables themselves
 * (`${A:-${B:-c}}`) and are only read when they are used; `message` is taken as written. Any other `$` is
 * an error. Only string values are interpolated, never keys.
 *
 * Variables come from the process environment first, then from the env files: `.env` beside the Compose
 * file, or the files named with `--env-file` ({@link composeEnvironment}).
 */

/** A variable's value, or undefined when it is not set. */
export type Lookup = (name: string) => string | undefined;

/** What interpolation notes as it goes. */
export interface InterpolationState {
  /** Variables that were not set and had no default, each once, in the order they were met. */
  readonly unset: string[];
}

const isNameStart = (c: string | undefined): boolean => c !== undefined && /^[A-Za-z_]$/.test(c);
const isNameChar = (c: string | undefined): boolean => c !== undefined && /^[A-Za-z0-9_]$/.test(c);

/** The index of the `}` that closes a `${` whose content starts at `from`, or -1. */
function closingBrace(text: string, from: number): number {
  let depth = 0;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (c === '$' && text[i + 1] === '$') i++;
    else if (c === '$' && text[i + 1] === '{') {
      depth++;
      i++;
    } else if (c === '}') {
      if (depth === 0) return i;
      depth--;
    }
  }
  return -1;
}

/**
 * Interpolate one string. `fail` gets the detail of an error (an invalid `$`, or a required variable that
 * is missing) and throws.
 */
export function interpolateText(text: string, lookup: Lookup, state: InterpolationState, fail: (detail: string) => never): string {
  if (!text.includes('$')) return text;
  const invalid = (): never => fail(`invalid interpolation in '${text}' (write $$ for a literal $)`);
  let out = '';
  let i = 0;
  while (i < text.length) {
    const c = text[i] as string;
    if (c !== '$') {
      out += c;
      i++;
      continue;
    }
    const next = text[i + 1];
    if (next === '$') {
      out += '$';
      i += 2;
      continue;
    }
    const braced = next === '{';
    const start = i + (braced ? 2 : 1);
    if (!isNameStart(text[start])) return invalid();
    let end = start + 1;
    while (isNameChar(text[end])) end++;
    const name = text.slice(start, end);
    const value = lookup(name);
    if (!braced) {
      if (value === undefined && !state.unset.includes(name)) state.unset.push(name);
      out += value ?? '';
      i = end;
      continue;
    }
    const close = closingBrace(text, end);
    if (close === -1) return invalid();
    const colon = text[end] === ':';
    const op = text[end + (colon ? 1 : 0)];
    if (end === close) {
      if (value === undefined && !state.unset.includes(name)) state.unset.push(name);
      out += value ?? '';
    } else {
      if (op !== '-' && op !== '?' && op !== '+') return invalid();
      const arg = text.slice(end + (colon ? 2 : 1), close);
      const missing = value === undefined || (colon && value === '');
      if (op === '-') out += missing ? interpolateText(arg, lookup, state, fail) : value;
      else if (op === '+') out += missing ? '' : interpolateText(arg, lookup, state, fail);
      else if (!missing) out += value;
      else return fail(`required variable '${name}' is missing a value${arg === '' ? '' : `: ${arg}`}`);
    }
    i = close + 1;
  }
  return out;
}

/**
 * Interpolate every string value of parsed data (keys are left alone). `at` is the path of `value` for
 * messages: `services.docs.ports[0]`. `fail` gets the path and the detail.
 */
export function interpolateValue(value: unknown, lookup: Lookup, state: InterpolationState, fail: (at: string, detail: string) => never, at = ''): unknown {
  if (typeof value === 'string') return interpolateText(value, lookup, state, (detail) => fail(at, detail));
  if (Array.isArray(value)) return value.map((v, i) => interpolateValue(v, lookup, state, fail, `${at}[${i}]`));
  if (value !== null && typeof value === 'object') {
    // fromEntries defines own data properties, so a `__proto__` key stays data.
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, interpolateValue(v, lookup, state, fail, at === '' ? k : `${at}.${k}`)]));
  }
  return value;
}

const isBlank = (c: string | undefined): boolean => c === ' ' || c === '\t';

function trimBlanks(s: string): string {
  let a = 0;
  let b = s.length;
  while (a < b && isBlank(s[a])) a++;
  while (b > a && isBlank(s[b - 1])) b--;
  return s.slice(a, b);
}

/** Only blanks or a `#` comment may follow a quoted value. */
function onlyComment(rest: string): boolean {
  const r = trimBlanks(rest);
  return r === '' || r.startsWith('#');
}

/**
 * Read an env file (`.env`): `NAME=value` lines, blank lines and `#` comments, an optional `export ` before
 * the name. A value is unquoted (trimmed; ` #` begins a comment), 'single-quoted' (taken as written) or
 * "double-quoted" (escapes `\n \r \t \" \\ \$`); unquoted and double-quoted values are interpolated, from
 * `lookup` and then from the lines above. A name alone (`NAME`) is a variable taken from the environment and
 * adds nothing. A later line wins. The variables are added to `vars`. Errors are `E_DATA` naming the file
 * and line.
 */
export function parseEnvFile(text: string, file: string, lookup: Lookup, state: InterpolationState, vars = new Map<string, string>()): Map<string, string> {
  const both: Lookup = (name) => lookup(name) ?? vars.get(name);
  const lines = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).split('\n');
  for (let n = 0; n < lines.length; n++) {
    const fail = (detail: string): never => {
      throw new SitefileError('E_DATA', `${file}:${n + 1}: ${detail}`);
    };
    let line = trimBlanks((lines[n] as string).replace(/\r$/, ''));
    if (line === '' || line.startsWith('#')) continue;
    if (line.startsWith('export') && isBlank(line[6])) line = trimBlanks(line.slice(6));
    const eq = line.indexOf('=');
    const name = trimBlanks(eq === -1 ? line : line.slice(0, eq));
    if (!/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(name)) fail('expected NAME=value');
    if (eq === -1) continue;
    const raw = trimBlanks(line.slice(eq + 1));
    let value: string;
    if (raw.startsWith("'")) {
      const close = raw.indexOf("'", 1);
      if (close === -1 || !onlyComment(raw.slice(close + 1))) fail('expected a closing quote and nothing after it but a comment');
      value = raw.slice(1, close);
    } else if (raw.startsWith('"')) {
      let quoted = '';
      let i = 1;
      for (; i < raw.length && raw[i] !== '"'; i++) {
        const c = raw[i] as string;
        if (c !== '\\' || i + 1 >= raw.length) {
          quoted += c;
          continue;
        }
        const e = raw[++i] as string;
        // An escaped dollar is a literal one, which interpolation writes `$$`.
        quoted += e === 'n' ? '\n' : e === 'r' ? '\r' : e === 't' ? '\t' : e === '"' ? '"' : e === '\\' ? '\\' : e === '$' ? '$$' : `\\${e}`;
      }
      if (i >= raw.length || !onlyComment(raw.slice(i + 1))) fail('expected a closing quote and nothing after it but a comment');
      value = interpolateText(quoted, both, state, fail);
    } else {
      // A comment needs a blank before its `#`, which may be the one after the `=`.
      const rest = line.slice(eq + 1);
      const comment = /[ \t]#/.exec(rest);
      value = interpolateText(trimBlanks(comment ? rest.slice(0, comment.index) : rest), both, state, fail);
    }
    vars.set(name, value);
  }
  return vars;
}

/**
 * The variables of a Compose file: the process environment first, then the env files. `envFiles` are the
 * `--env-file` paths (a later one wins; a missing one is `E_NOT_FOUND`); with none, `.env` in `dir` (the
 * Compose file's directory) when it exists, named `defaultLabel` in messages. `base` is what comes before
 * the env files: the process environment, or for an included file the including file's variables.
 */
export async function composeEnvironment(dir: string, defaultLabel: string, envFiles: readonly string[], state: InterpolationState, base: Lookup | NodeJS.ProcessEnv = process.env): Promise<Lookup> {
  const fromProcess: Lookup = typeof base === 'function' ? base : (name) => base[name];
  const vars = new Map<string, string>();
  if (envFiles.length === 0) {
    const text = await readFile(path.join(dir, '.env'), 'utf8').catch(() => undefined);
    if (text !== undefined) parseEnvFile(text, defaultLabel, fromProcess, state, vars);
  }
  for (const file of envFiles) {
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (e) {
      throw new SitefileError('E_NOT_FOUND', `cannot read env file '${file}'`, undefined, { cause: e });
    }
    parseEnvFile(text, file, fromProcess, state, vars);
  }
  return (name) => fromProcess(name) ?? vars.get(name);
}
